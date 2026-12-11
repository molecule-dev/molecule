package e2b

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var _ codesandbox.RestrictedNetwork = (*handle)(nil)
var _ codesandbox.PublicInternetNetwork = (*handle)(nil)
var _ codesandbox.EgressVerifier = (*Provider)(nil)

const denyAllEgress = "0.0.0.0/0"
const egressControl = "registry.npmjs.org"
const egressDeniedHost = "example.com"
const egressDeniedAddress = "1.1.1.1"

var nonPublicIPv4 = []string{
	"10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
	"192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
}

func validEgressDestinations(destinations []string) bool {
	if len(destinations) > 64 {
		return false
	}
	for _, target := range destinations {
		prefix, err := netip.ParsePrefix(target)
		if err == nil && prefix.Bits() > 0 || domainPattern.MatchString(strings.TrimPrefix(target, "*.")) {
			continue
		}
		return false
	}
	return true
}

func (h *handle) RestrictNetwork(ctx context.Context, destinations []string) error {
	if !validEgressDestinations(destinations) {
		return codesandbox.ErrInput
	}
	return h.updateEgress(ctx, destinations, []string{denyAllEgress})
}

func (h *handle) AllowPublicInternet(ctx context.Context) error {
	return h.updateEgress(ctx, nil, nonPublicIPv4)
}

func (h *handle) updateEgress(ctx context.Context, allowed, denied []string) error {
	if _, err := h.provider.lookup(ctx, h.id); err != nil {
		return err
	}
	// Both fields are explicit so clearing the allowlist cannot keep old rules.
	policy := struct {
		AllowOut []string `json:"allowOut"`
		DenyOut  []string `json:"denyOut"`
	}{AllowOut: append([]string{}, allowed...), DenyOut: denied}
	_, err := h.provider.send(ctx, http.MethodPut, "/sandboxes/"+h.id+"/network", nil, policy, nil)
	return err
}

func (h *handle) VerifyNetwork(ctx context.Context, control string) error {
	if !domainPattern.MatchString(control) || control == egressDeniedHost {
		return codesandbox.ErrInput
	}
	verdict, err := h.observeEgress(ctx, control)
	if err != nil {
		return err
	}
	if verdict.State != codesandbox.EgressFiltered {
		return errors.New(verdict.Detail)
	}
	return nil
}

func (p *Provider) VerifyEgress(ctx context.Context) (verdict codesandbox.EgressVerdict, err error) {
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	allowed := []string{egressControl, "*.npmjs.org"}
	instance, err := p.create(ctx, codesandbox.Create{ProjectID: "go-egress-" + uuid.New(), Lifetime: time.Minute, Ephemeral: true}, allowed)
	if err != nil {
		return codesandbox.EgressVerdict{State: codesandbox.EgressInconclusive, Detail: "Could not create an isolated E2B egress probe."}, err
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
		defer cancel()
		if cleanupErr := p.Destroy(cleanup, instance.ID()); cleanupErr != nil {
			err = errors.Join(err, p.Destroy(cleanup, instance.ID()))
		}
	}()
	probe := instance.(*handle)
	policyErr := probe.RestrictNetwork(ctx, allowed)
	verdict, err = probe.observeEgress(ctx, egressControl)
	if policyErr != nil && verdict.State != codesandbox.EgressOpen {
		return codesandbox.EgressVerdict{State: codesandbox.EgressInconclusive, Detail: "Could not attribute observed egress to the requested policy."}, errors.Join(err, policyErr)
	}
	return verdict, err
}

func (h *handle) observeEgress(ctx context.Context, control string) (codesandbox.EgressVerdict, error) {
	result := [3]int{-1, -1, -1}
	for i, target := range [...]string{control, egressDeniedHost, egressDeniedAddress} {
		command := "curl --noproxy '*' --silent --head --max-time 8 --output /dev/null --write-out '%{http_code}' "
		if i != 0 {
			// A certificate error on a denied destination must not hide an open route.
			command += "--insecure "
		}
		probe, err := h.Exec(ctx, command+shellQuote("https://"+target+"/"), codesandbox.ExecOptions{Timeout: 12 * time.Second})
		if err != nil {
			return classifyEgress(result), err
		}
		code := strings.TrimSpace(probe.Stdout)
		if status, err := strconv.Atoi(code); len(code) == 3 && err == nil && (status == 0 || status >= 100 && status <= 599) {
			result[i] = status
		}
	}
	return classifyEgress(result), nil
}

func classifyEgress(status [3]int) codesandbox.EgressVerdict {
	switch {
	case status[1] > 0 || status[2] > 0:
		return codesandbox.EgressVerdict{State: codesandbox.EgressOpen, Detail: "The sandbox reached a destination outside its allowlist."}
	case status[0] > 0 && status[1] == 0 && status[2] == 0:
		return codesandbox.EgressVerdict{State: codesandbox.EgressFiltered, Detail: "The sandbox reached its control host and both denied destinations stayed unreachable."}
	default:
		return codesandbox.EgressVerdict{State: codesandbox.EgressInconclusive, Detail: "The sandbox did not produce a complete egress observation."}
	}
}
