// Package defaultrollout coordinates ready-first and in-place rolling deployments.
package defaultrollout

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

const (
	DefaultDrain            = 25 * time.Second
	DefaultReadinessTimeout = 120 * time.Second
	DefaultSoakProbe        = 2 * time.Second
	DefaultMinHealthy       = 1
)

type ResolvedPolicy struct {
	Replicas         int
	MinHealthy       int
	Soak             time.Duration
	SoakProbe        time.Duration
	SoakGrace        time.Duration
	Drain            time.Duration
	ReadinessTimeout time.Duration
	Rollback         deployrollout.Rollback
	Resume           bool
}

func ResolvePolicy(input deployrollout.Policy, instanceCount int) (ResolvedPolicy, error) {
	if input.Replicas < 0 || input.MinHealthy < 0 || instanceCount < 0 ||
		input.MaxUnavailable != nil && *input.MaxUnavailable < 0 ||
		input.Soak < 0 || input.SoakProbe < 0 || input.SoakGrace < 0 ||
		input.ReadinessTimeout < 0 || input.Drain != nil && *input.Drain < 0 {
		return ResolvedPolicy{}, deployrollout.ErrInput
	}
	policy := ResolvedPolicy{
		Replicas: max(1, instanceCount), MinHealthy: DefaultMinHealthy, Soak: input.Soak, SoakProbe: DefaultSoakProbe,
		SoakGrace: input.Soak + time.Minute, Drain: DefaultDrain, ReadinessTimeout: DefaultReadinessTimeout,
		Rollback: deployrollout.Reverse, Resume: !input.DisableResume,
	}
	if input.Replicas != 0 {
		policy.Replicas = input.Replicas
	}
	if input.MaxUnavailable != nil {
		policy.MinHealthy = max(1, instanceCount-*input.MaxUnavailable)
	}
	if input.MinHealthy != 0 {
		policy.MinHealthy = input.MinHealthy
	}
	if input.SoakProbe != 0 {
		policy.SoakProbe = input.SoakProbe
	}
	if input.SoakGrace != 0 {
		policy.SoakGrace = input.SoakGrace
	}
	if input.Drain != nil {
		policy.Drain = *input.Drain
	}
	if input.ReadinessTimeout != 0 {
		policy.ReadinessTimeout = input.ReadinessTimeout
	}
	if input.Rollback != "" {
		policy.Rollback = input.Rollback
	}
	if policy.Rollback != deployrollout.Reverse && policy.Rollback != deployrollout.None || policy.SoakGrace < policy.Soak {
		return ResolvedPolicy{}, deployrollout.ErrInput
	}
	return policy, nil
}

type runHooks struct {
	deployrollout.Hooks
}

func prepareHooks(hooks deployrollout.Hooks) runHooks {
	if hooks.Now == nil {
		hooks.Now = time.Now
	}
	if hooks.Sleep == nil {
		hooks.Sleep = sleep
	}
	return runHooks{Hooks: hooks}
}

func sleep(ctx context.Context, wait time.Duration) error {
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (h runHooks) progress(message string) {
	if h.Progress == nil {
		return
	}
	defer func() { _ = recover() }()
	h.Progress(message)
}

func (h runHooks) canceled(ctx context.Context) bool {
	if ctx.Err() != nil {
		return true
	}
	if h.IsCanceled == nil {
		return false
	}
	stop, err := h.IsCanceled(ctx)
	return err == nil && stop
}

func bounded(ctx context.Context, budget time.Duration, run func(context.Context) error) error {
	if budget == 0 {
		return run(ctx)
	}
	request, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	return run(request)
}

func (h runHooks) soak(ctx context.Context, machine deployrollout.Instance, probe func(context.Context, deployrollout.Instance) (bool, error), policy ResolvedPolicy) (bool, error) {
	if policy.Soak == 0 {
		return true, nil
	}
	if probe == nil {
		return false, deployrollout.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, policy.SoakGrace)
	defer cancel()
	deadline := h.Now().Add(policy.SoakGrace)
	var healthySince time.Time
	var observingHealthy bool
	for {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if h.canceled(ctx) {
			return false, context.Canceled
		}
		working, err := probe(ctx, machine)
		if err := ctx.Err(); err != nil {
			return false, err
		}
		now := h.Now()
		if err != nil || !working {
			observingHealthy = false
		} else {
			if !observingHealthy {
				healthySince = now
				observingHealthy = true
			}
			if now.Sub(healthySince) >= policy.Soak {
				return true, nil
			}
		}
		if !now.Before(deadline) {
			return false, nil
		}
		if err := h.Sleep(ctx, min(policy.SoakProbe, deadline.Sub(now))); err != nil {
			return false, err
		}
	}
}
