package sprites

import (
	"context"
	"net"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const deniedProbeHost = "example.com"

var _ codesandbox.RestrictedNetwork = (*sandbox)(nil)

func publicDomain(domain string) bool {
	return len(domain) <= 253 && hostName.MatchString(domain) && net.ParseIP(domain) == nil &&
		!strings.HasSuffix(domain, ".local") && !strings.HasSuffix(domain, ".internal")
}

func (s *sandbox) RestrictNetwork(ctx context.Context, domains []string) error {
	if len(domains) == 0 || len(domains) > 64 || slices.Contains(domains, deniedProbeHost) {
		return codesandbox.ErrInput
	}
	if err := s.ensureActive(ctx); err != nil {
		return err
	}
	rules := make([]NetworkRule, 0, len(domains))
	unique := make(map[string]bool)
	for _, domain := range domains {
		if !publicDomain(domain) {
			return codesandbox.ErrInput
		}
		if !unique[domain] {
			rules = append(rules, NetworkRule{Domain: domain, Action: "allow"})
			unique[domain] = true
		}
	}
	return s.apply(ctx, rules)
}

func (s *sandbox) VerifyNetwork(ctx context.Context, allowedDomain string) error {
	if !publicDomain(allowedDomain) || allowedDomain == deniedProbeHost {
		return codesandbox.ErrInput
	}
	work, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	for {
		good, err := s.probe(work, allowedDomain)
		if err == nil && validHTTP(good) {
			blocked, err := s.probe(work, deniedProbeHost)
			if err == nil && !validHTTP(blocked) && blocked.Stdout == "000" && slices.Contains([]int{6, 7, 28, 35, 52, 56}, blocked.ExitCode) {
				return nil
			}
		}
		timer := time.NewTimer(2 * time.Second)
		select {
		case <-timer.C:
		case <-work.Done():
			timer.Stop()
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return codesandbox.ErrUnsupported
		}
	}
}

func (s *sandbox) probe(ctx context.Context, hostname string) (codesandbox.ExecResult, error) {
	return s.run(ctx, "curl", []string{"--silent", "--head", "--connect-timeout", "3", "--max-time", "5", "--output", "/dev/null",
		"--write-out", "%{http_code}", "--", "https://" + hostname + "/"}, codesandbox.ExecOptions{Timeout: 8 * time.Second})
}

func validHTTP(result codesandbox.ExecResult) bool {
	code, err := strconv.Atoi(result.Stdout)
	return result.ExitCode == 0 && err == nil && code >= 200 && code <= 599
}
