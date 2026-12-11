package modal

import (
	"context"
	"fmt"
	"math"

	"github.com/molecule-dev/molecule/go/core/modelhosting"
)

var _ modelhosting.Estimator = (*Provider)(nil)

const priceDate = "2026-09-30"
const priceSource = "https://modal.com/pricing"

func (p *Provider) Estimate(ctx context.Context, spec modelhosting.Spec, load modelhosting.ExpectedLoad) (modelhosting.CostEstimate, error) {
	var empty modelhosting.CostEstimate
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if err := modelhosting.AssertDeployable(spec, p.Capabilities()); err != nil {
		return empty, err
	}
	if !(load.RequestsPerDay >= 0 && load.BusyMSPerRequest >= 0) || math.IsInf(load.RequestsPerDay, 0) || math.IsInf(load.BusyMSPerRequest, 0) {
		return empty, modelhosting.ErrSpec
	}
	result := modelhosting.CostEstimate{Currency: "USD"}
	line := func(item, unit string, price float64) {
		result.Basis = append(result.Basis, modelhosting.PriceBasis{Item: item, Unit: unit, UnitPrice: price, Source: priceSource, VerifiedAt: priceDate})
	}
	var perSecond float64
	if spec.Accelerator.Kind == modelhosting.GPU {
		gpu, err := gpuFor(spec.Accelerator)
		if err != nil {
			return empty, err
		}
		perSecond = map[string]float64{"T4": 0.000164, "L4": 0.000222}[gpu]
		if perSecond == 0 {
			return empty, modelhosting.ErrUnsupported
		}
		line("GPU "+gpu, "USD/second", perSecond)
	} else {
		const cpuPrice = 0.0000131
		cores := spec.CPU
		if cores == 0 {
			cores = 2
		}
		perSecond = cores * cpuPrice
		line(fmt.Sprintf("%g CPU cores", cores), "USD/core-second", cpuPrice)
	}
	const memoryPrice = 0.00000222 / 3600
	gib := float64(spec.MemoryMB) / 1024
	if gib == 0 {
		gib = 4
	}
	perSecond += gib * memoryPrice
	line(fmt.Sprintf("%g GiB memory", gib), "USD/GiB-second", memoryPrice)
	multiplier := 1.75
	if spec.Region == "us" || spec.Region == "eu" {
		multiplier = 1.15
	}
	line("Region multiplier ("+spec.Region+")", "x", multiplier)
	seconds := load.BusyMSPerRequest / 1000 * load.RequestsPerDay * 30
	if spec.Scaling.MinInstances > 0 {
		seconds = float64(spec.Scaling.MinInstances) * 86400 * 30
	}
	monthly := seconds * perSecond * multiplier
	if math.IsInf(monthly, 0) || math.IsNaN(monthly) || monthly > math.MaxFloat64/100 {
		return empty, modelhosting.ErrSpec
	}
	result.Monthly = math.Round(monthly*100) / 100
	return result, nil
}
