package docker

import (
	"context"
	"math"
	"net/http"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

var _ codesandbox.ResourceAdjuster = (*sandbox)(nil)

func (p *Provider) limits(input codesandbox.ResourceLimits) (map[string]any, error) {
	if input.DiskMB != 0 || input.CPUKind != "" {
		return nil, codesandbox.ErrUnsupported
	}
	if input.CPU != 0 && !(input.CPU >= 0.1 && input.CPU <= p.config.CPU) ||
		input.MemoryMB != 0 && (input.MemoryMB < 64 || input.MemoryMB > p.config.MemoryMB) ||
		input.PIDsLimit < 0 || input.PIDsLimit > 128 {
		return nil, codesandbox.ErrInput
	}
	result := make(map[string]any, 4)
	if input.CPU != 0 {
		result["NanoCpus"] = int64(math.Round(input.CPU * 1e9))
	}
	if input.MemoryMB != 0 {
		memory := input.MemoryMB << 20
		result["Memory"], result["MemorySwap"] = memory, memory*2
	}
	if input.PIDsLimit != 0 {
		result["PidsLimit"] = input.PIDsLimit
	}
	return result, nil
}

func (p *Provider) checkResourceSupport(ctx context.Context, limits codesandbox.ResourceLimits) error {
	var supports struct {
		CpuCfsPeriod bool
		CpuCfsQuota  bool
		MemoryLimit  bool
		SwapLimit    bool
		PidsLimit    bool
	}
	if _, err := p.api(ctx, httpclient.Request{URL: "/info"}, &supports); err != nil {
		return err
	}
	if limits.CPU != 0 && (!supports.CpuCfsPeriod || !supports.CpuCfsQuota) ||
		limits.MemoryMB != 0 && (!supports.MemoryLimit || !supports.SwapLimit) || limits.PIDsLimit != 0 && !supports.PidsLimit {
		return codesandbox.ErrUnsupported
	}
	return nil
}

// SetResources adjusts explicitly requested limits without changing isolation or network policy.
func (s *sandbox) SetResources(ctx context.Context, input codesandbox.ResourceLimits) error {
	limits, err := s.provider.limits(input)
	if err != nil {
		return err
	}
	if _, err = s.provider.inspect(ctx, s.id); err != nil {
		return err
	}
	if len(limits) == 0 {
		return nil
	}
	if err := s.provider.checkResourceSupport(ctx, input); err != nil {
		return err
	}
	_, err = s.provider.api(ctx, httpclient.Request{Method: http.MethodPost, URL: "/containers/" + s.id + "/update", Body: limits}, nil)
	return err
}
