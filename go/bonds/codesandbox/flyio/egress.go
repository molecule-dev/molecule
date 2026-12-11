package flyio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const (
	defaultEgressPolicyName   = "molecule-sandbox-egress"
	defaultEgressProbeTargets = "1.1.1.1:443,8.8.8.8:443"
	egressProbeExitBlocked    = 0
	egressProbeExitOpen       = 9
)

type egressProbeTarget struct {
	Host string
	Port int
}

// ParseEgressAllowedPorts parses a comma-separated list of TCP ports (1..65535).
func ParseEgressAllowedPorts(raw string) ([]int, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	var out []int
	for part := range strings.SplitSeq(trimmed, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		p, err := strconv.Atoi(part)
		if err != nil || p < 1 || p > 65535 {
			return nil, fmt.Errorf("%w: invalid egress allowed port %q", codesandbox.ErrInput, part)
		}
		if !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	slices.Sort(out)
	return out, nil
}

// ParseEgressProbeTargets parses literal IPv4 or bracketed IPv6 host:port targets.
func ParseEgressProbeTargets(raw string) ([]egressProbeTarget, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		trimmed = defaultEgressProbeTargets
	}
	var out []egressProbeTarget
	for part := range strings.SplitSeq(trimmed, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		host, portStr, err := net.SplitHostPort(part)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid egress probe target %q", codesandbox.ErrInput, part)
		}
		ip := net.ParseIP(host)
		if ip == nil {
			return nil, fmt.Errorf("%w: egress probe target %q must use a literal IP address", codesandbox.ErrInput, part)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("%w: invalid port in egress probe target %q", codesandbox.ErrInput, part)
		}
		out = append(out, egressProbeTarget{Host: ip.String(), Port: port})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: at least one egress probe target is required", codesandbox.ErrInput)
	}
	return out, nil
}

// BuildEgressProbeCommand builds the argv that tests raw TCP reachability from inside a probe Machine.
func BuildEgressProbeCommand(targets []egressProbeTarget) []string {
	encoded, _ := json.Marshal(targets)
	script := fmt.Sprintf(`const net = require('node:net');
const targets = %s;
Promise.all(targets.map((t) => new Promise((resolve) => {
  const s = net.connect({ host: t.Host, port: t.Port, timeout: 3000 });
  const done = (open) => { s.destroy(); resolve(open); };
  s.once('connect', () => done(true));
  s.once('timeout', () => done(false));
  s.once('error', () => done(false));
}))).then((results) => process.exit(results.some(Boolean) ? %d : %d));`, string(encoded), egressProbeExitOpen, egressProbeExitBlocked)
	return []string{"node", "-e", script}
}

type networkPolicy struct {
	ID    string              `json:"id,omitempty"`
	Name  string              `json:"name"`
	Rules []networkPolicyRule `json:"rules"`
}

type networkPolicyRule struct {
	Action string              `json:"action"`
	Ports  []networkPolicyPort `json:"ports,omitempty"`
}

type networkPolicyPort struct {
	Protocol string `json:"protocol"`
	Port     int    `json:"port"`
}

// ExtractPolicyID finds an existing policy ID by name.
func ExtractPolicyID(policies []networkPolicy, name string) string {
	for _, pol := range policies {
		if pol.Name == name && pol.ID != "" {
			return pol.ID
		}
	}
	return ""
}

// ExtractPolicyPorts extracts sorted TCP allow ports from a matching named policy.
func ExtractPolicyPorts(policies []networkPolicy, name string) ([]int, bool) {
	for _, pol := range policies {
		if pol.Name != name {
			continue
		}
		var ports []int
		for _, rule := range pol.Rules {
			if !strings.EqualFold(rule.Action, "allow") {
				continue
			}
			for _, p := range rule.Ports {
				if (p.Protocol == "" || strings.EqualFold(p.Protocol, "tcp")) && p.Port >= 1 && p.Port <= 65535 {
					if !slices.Contains(ports, p.Port) {
						ports = append(ports, p.Port)
					}
				}
			}
		}
		slices.Sort(ports)
		return ports, true
	}
	return nil, false
}

// UnexpectedPolicyPorts returns ports present in actual that were not expected.
func UnexpectedPolicyPorts(expected, actual []int) []int {
	var extra []int
	for _, p := range actual {
		if !slices.Contains(expected, p) {
			extra = append(extra, p)
		}
	}
	return extra
}

// DescribePublicReach summarizes whether a target port is permitted by the egress allowlist.
func DescribePublicReach(allowedPorts []int, targetPort int) string {
	if slices.Contains(allowedPorts, targetPort) {
		return fmt.Sprintf("port %d is explicitly permitted by egress policy", targetPort)
	}
	return fmt.Sprintf("port %d is blocked by egress policy", targetPort)
}

// VerdictForProbeExit maps a probe Machine exit code to an EgressState.
func VerdictForProbeExit(exitCode int) codesandbox.EgressState {
	switch exitCode {
	case egressProbeExitBlocked:
		return codesandbox.EgressFiltered
	case egressProbeExitOpen:
		return codesandbox.EgressOpen
	default:
		return codesandbox.EgressInconclusive
	}
}

func (p *Provider) egressPolicyName() string {
	if p.config.EgressPolicyName != "" {
		return p.config.EgressPolicyName
	}
	return defaultEgressPolicyName
}

func (p *Provider) effectiveEgressPorts(region string) []int {
	if len(p.config.EgressAllowedPorts) == 0 && len(p.privateServicesForRegion(region)) == 0 {
		return nil
	}
	return MergeEgressPorts(p.config.EgressAllowedPorts, p.privateServicesForRegion(region))
}

func (p *Provider) applyEgressPolicy(ctx context.Context, appName string, allowedPorts []int) error {
	if len(allowedPorts) == 0 {
		return nil
	}
	policyName := p.egressPolicyName()
	var existing []networkPolicy
	if err := p.request(ctx, http.MethodGet, "/apps/"+appName+"/network_policies", nil, nil, &existing); err != nil && !errors.Is(err, codesandbox.ErrNotFound) {
		return err
	}
	ports := make([]networkPolicyPort, 0, len(allowedPorts))
	for _, port := range allowedPorts {
		ports = append(ports, networkPolicyPort{Protocol: "tcp", Port: port})
	}
	payload := map[string]any{
		"name": policyName,
		"selector": map[string]bool{
			"all": true,
		},
		"rules": []map[string]any{
			{
				"action": "allow",
				"ports":  ports,
			},
		},
	}
	if id := ExtractPolicyID(existing, policyName); id != "" {
		payload["id"] = id
	}
	// Deliberately NO trailing slash on /network_policies.
	return p.request(ctx, http.MethodPost, "/apps/"+appName+"/network_policies", nil, payload, nil)
}

// ReconcileEgressPolicy reapplies the configured egress policy to an existing Fly app.
func (p *Provider) ReconcileEgressPolicy(ctx context.Context, appName, region string) error {
	if !p.appInNamespace(appName) {
		return codesandbox.ErrInput
	}
	if region == "" {
		region = p.config.Region
	}
	ports := p.effectiveEgressPorts(region)
	if len(ports) == 0 {
		return nil
	}
	return p.applyEgressPolicy(ctx, appName, ports)
}

// VerifyEgress boots a throwaway probe Machine behind the configured Fly egress policy
// and verifies both live TCP blocking and policy readback parity.
func (p *Provider) VerifyEgress(ctx context.Context) (codesandbox.EgressVerdict, error) {
	targets, err := ParseEgressProbeTargets(p.config.EgressProbeTargets)
	if err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: err.Error(),
		}, nil
	}
	allowedPorts := p.effectiveEgressPorts(p.config.Region)
	if len(allowedPorts) == 0 {
		return codesandbox.EgressVerdict{
			State:       codesandbox.EgressOpen,
			Detail:      "no Fly egress network policy ports are configured",
			Remediation: "Configure EgressAllowedPorts on the Fly.io sandbox provider so per-app network policies restrict outbound traffic.",
		}, nil
	}

	probeID := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	probeProject := "egress-probe-" + probeID
	probeApp, err := p.appFor(probeProject)
	if err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("could not derive Fly egress probe app: %v", err),
		}, nil
	}
	if err := p.ensureApp(ctx, probeApp, probeProject); err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("could not create Fly egress probe app: %v", err),
		}, nil
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		_ = p.DestroyApp(cleanup, probeApp)
	}()

	if err := p.applyEgressPolicy(ctx, probeApp, allowedPorts); err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("could not apply Fly egress policy to probe app: %v", err),
		}, nil
	}

	// Read back the applied network policy to verify there is no unexpected drift.
	var applied []networkPolicy
	if err := p.request(ctx, http.MethodGet, "/apps/"+probeApp+"/network_policies", nil, nil, &applied); err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("could not read back Fly egress policy: %v", err),
		}, nil
	}
	actualPorts, found := ExtractPolicyPorts(applied, p.egressPolicyName())
	if !found {
		return codesandbox.EgressVerdict{
			State:       codesandbox.EgressOpen,
			Detail:      fmt.Sprintf("egress policy %q was not present after apply", p.egressPolicyName()),
			Remediation: "Verify Fly Machines API network_policies support for the organization.",
		}, nil
	}
	if extra := UnexpectedPolicyPorts(allowedPorts, actualPorts); len(extra) > 0 {
		return codesandbox.EgressVerdict{
			State:       codesandbox.EgressOpen,
			Detail:      fmt.Sprintf("egress policy %q contains unexpected open ports %v", p.egressPolicyName(), extra),
			Remediation: "Reconcile the Fly app network policy to remove unexpected open ports.",
		}, nil
	}

	probeImage := p.config.EgressProbeImage
	if probeImage == "" {
		probeImage = p.config.BaseImage
	}
	probeEnv := map[string]string{
		"HTTP_PROXY": "", "HTTPS_PROXY": "", "ALL_PROXY": "", "NO_PROXY": "",
		"http_proxy": "", "https_proxy": "", "all_proxy": "", "no_proxy": "",
		"NODE_OPTIONS": "",
	}
	var created machine
	if err := p.request(ctx, http.MethodPost, "/apps/"+probeApp+"/machines", nil, map[string]any{
		"name":   "egress-probe-" + probeID,
		"region": p.config.Region,
		"config": map[string]any{
			"image":        probeImage,
			"env":          probeEnv,
			"auto_destroy": true,
			"restart":      map[string]string{"policy": "no"},
			"guest":        map[string]any{"cpus": 1, "cpu_kind": codesandbox.CPUKindShared, "memory_mb": 256},
			"metadata": map[string]string{
				metadataPrefix + "managed":   "true",
				metadataPrefix + "projectId": "egress-probe-" + probeID,
			},
		},
	}, &created); err != nil || !machineID.MatchString(created.ID) {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("could not create Fly egress probe machine: %v", err),
		}, nil
	}
	box := &sandbox{provider: p, app: probeApp, machine: created.ID}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_ = p.request(cleanup, http.MethodDelete, box.path(), nil, nil, nil)
	}()

	if created.State != "started" {
		if err := box.wait(ctx, "started"); err != nil {
			return codesandbox.EgressVerdict{
				State:  codesandbox.EgressInconclusive,
				Detail: fmt.Sprintf("egress probe machine did not start: %v", err),
			}, nil
		}
	}

	timeout := p.config.EgressProbeTimeout
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	result, err := box.raw(ctx, BuildEgressProbeCommand(targets), timeout)
	if err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("egress probe exec failed: %v", err),
		}, nil
	}

	state := VerdictForProbeExit(result.ExitCode)
	switch state {
	case codesandbox.EgressFiltered:
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressFiltered,
			Detail: fmt.Sprintf("Fly egress policy %q verified: probe targets blocked (allowed ports: %v)", p.egressPolicyName(), actualPorts),
		}, nil
	case codesandbox.EgressOpen:
		return codesandbox.EgressVerdict{
			State:       codesandbox.EgressOpen,
			Detail:      fmt.Sprintf("Fly egress probe reached a blocked target directly (%s)", p.config.EgressProbeTargets),
			Remediation: "Ensure the Fly app network policy denies outbound connections to non-allowlisted ports.",
		}, nil
	default:
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("Fly egress probe exited unexpectedly with code %d", result.ExitCode),
		}, nil
	}
}
