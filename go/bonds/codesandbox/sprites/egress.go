package sprites

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	fly "github.com/superfly/sprites-go"
)

const (
	defaultEgressPropagation  = 30 * time.Second
	defaultEgressPollInterval = 3 * time.Second
)

var _ codesandbox.EgressVerifier = (*Provider)(nil)

func (p *Provider) egressPropagation() time.Duration {
	if p.config.EgressPropagation != nil {
		if *p.config.EgressPropagation <= 0 {
			return 0
		}
		return *p.config.EgressPropagation
	}
	return defaultEgressPropagation
}

func (p *Provider) egressPollInterval() time.Duration {
	if p.config.EgressPollInterval > 0 {
		return p.config.EgressPollInterval
	}
	return defaultEgressPollInterval
}

func probeHostFromRules(rules []NetworkRule) string {
	for _, r := range rules {
		if r.Action != "allow" {
			continue
		}
		host := strings.TrimPrefix(r.Domain, "*.")
		if host != "" && host != deniedProbeHost {
			return host
		}
	}
	return ""
}

func probeHTTPSReachable(ctx context.Context, box *sandbox, host string) (reachable bool, ok bool) {
	cmd := fmt.Sprintf("curl -sS -o /dev/null --connect-timeout 3 --max-time 5 https://%s && echo OK || echo BLOCKED", host)
	res, err := box.Exec(ctx, cmd, codesandbox.ExecOptions{Timeout: 10 * time.Second})
	if err != nil {
		return false, false
	}
	out := strings.TrimSpace(res.Stdout)
	if strings.Contains(out, "OK") {
		return true, true
	}
	if strings.Contains(out, "BLOCKED") || res.ExitCode != 0 {
		return false, true
	}
	return false, false
}

// VerifyEgress creates a throwaway Sprite, applies the configured NetworkRules, and probes
// both an allowed target and the denied canary (waiting out policy propagation).
func (p *Provider) VerifyEgress(ctx context.Context) (codesandbox.EgressVerdict, error) {
	probeID := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	probeProject := "egress-probe-" + probeID
	name, err := p.name(probeProject)
	if err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("egress probe could not run: %v", err),
		}, nil
	}

	labels := []string{encode(projectTag, probeProject)}
	input := map[string]any{
		"name":              name,
		"url_settings":      map[string]string{"auth": "sprite"},
		"labels":            labels,
		"wait_for_capacity": true,
	}
	var created fly.SpriteInfo
	if err := p.request(ctx, http.MethodPost, "/v1/sprites", nil, input, &created); err != nil {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: fmt.Sprintf("egress probe could not run: %v", err),
		}, nil
	}
	box := &sandbox{provider: p, name: name, url: created.URL}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		_ = p.request(cleanup, http.MethodDelete, "/v1/sprites/"+name, nil, nil, nil)
	}()

	if len(p.config.NetworkRules) > 0 {
		if err := box.apply(ctx, p.config.NetworkRules); err != nil {
			return codesandbox.EgressVerdict{
				State:  codesandbox.EgressInconclusive,
				Detail: fmt.Sprintf("egress probe could not run: failed to apply network policy: %v", err),
			}, nil
		}
	}

	allowedHost := probeHostFromRules(p.config.NetworkRules)

	// Probe canary (example.com), polling through propagation window when rules are configured.
	canaryReachable, ok := probeHTTPSReachable(ctx, box, deniedProbeHost)
	if !ok {
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressInconclusive,
			Detail: "egress probe could not run: canary check returned indeterminate result",
		}, nil
	}

	if canaryReachable && len(p.config.NetworkRules) > 0 && p.egressPropagation() > 0 {
		deadline := time.Now().Add(p.egressPropagation())
		poll := p.egressPollInterval()
		for canaryReachable && time.Now().Before(deadline) {
			timer := time.NewTimer(min(poll, time.Until(deadline)))
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
				return codesandbox.EgressVerdict{
					State:  codesandbox.EgressInconclusive,
					Detail: "egress probe cancelled during policy propagation wait",
				}, nil
			}
			canaryReachable, ok = probeHTTPSReachable(ctx, box, deniedProbeHost)
			if !ok {
				return codesandbox.EgressVerdict{
					State:  codesandbox.EgressInconclusive,
					Detail: "egress probe could not run: canary re-check failed",
				}, nil
			}
		}
	}

	if canaryReachable {
		remediation := "Verify Sprites network policy enforcement for this organization."
		if len(p.config.NetworkRules) == 0 {
			remediation = "Configure defaultNetworkRules (NetworkRules) on the Sprites sandbox provider to restrict outbound egress."
		}
		return codesandbox.EgressVerdict{
			State:       codesandbox.EgressOpen,
			Detail:      fmt.Sprintf("canary host %s was reachable from the probe Sprite", deniedProbeHost),
			Remediation: remediation,
		}, nil
	}

	if allowedHost != "" {
		allowedReachable, allowedOK := probeHTTPSReachable(ctx, box, allowedHost)
		if !allowedOK || !allowedReachable {
			return codesandbox.EgressVerdict{
				State:       codesandbox.EgressInconclusive,
				Detail:      fmt.Sprintf("both canary %s and allowed target %s were unreachable — cannot distinguish filtering from missing egress", deniedProbeHost, allowedHost),
				Remediation: "Verify the Sprite has outbound connectivity to allowlisted domains.",
			}, nil
		}
		return codesandbox.EgressVerdict{
			State:  codesandbox.EgressFiltered,
			Detail: fmt.Sprintf("Sprites egress policy verified: %s reachable and %s blocked", allowedHost, deniedProbeHost),
		}, nil
	}

	return codesandbox.EgressVerdict{
		State:  codesandbox.EgressFiltered,
		Detail: fmt.Sprintf("Sprites egress policy verified: canary %s blocked", deniedProbeHost),
	}, nil
}
