package defaultrollout

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

type Provider struct{}

var _ deployrollout.Provider = Provider{}

func (Provider) Name() string { return "default" }

// DescribeRolloutResult summarizes a multi-replica rollout for an operator.
func DescribeRolloutResult(outcome deployrollout.Outcome, replicas int) string {
	if replicas <= 1 {
		return ""
	}
	retired := len(outcome.Retired)
	copies := "copies"
	if retired == 1 {
		copies = "copy"
	}
	return fmt.Sprintf("Running %d copies of this app. Replaced %d old %s one at a time. Each was told to finish its requests first.",
		replicas, retired, copies)
}

var errNotServing = errors.New("instance is not serving")

func identities(instances []deployrollout.Instance) (map[string]struct{}, error) {
	seen := make(map[string]struct{}, len(instances))
	for _, instance := range instances {
		_, duplicate := seen[instance.ID]
		if strings.TrimSpace(instance.ID) == "" || duplicate {
			return nil, fmt.Errorf("%w: blank or duplicate instance ID", deployrollout.ErrInput)
		}
		seen[instance.ID] = struct{}{}
	}
	return seen, nil
}

func (Provider) Run(ctx context.Context, opts deployrollout.Options) (deployrollout.Outcome, error) {
	if opts.Provider == nil {
		return deployrollout.Outcome{}, deployrollout.ErrInput
	}
	current := append([]deployrollout.Instance(nil), opts.Current...)
	seen, err := identities(current)
	if err != nil {
		return deployrollout.Outcome{}, err
	}
	policy, err := ResolvePolicy(opts.Policy, len(current))
	if err != nil {
		return deployrollout.Outcome{}, err
	}
	p := opts.Provider
	hooks := prepareHooks(opts.Hooks)
	var probe func(context.Context, deployrollout.Instance) (bool, error)
	if prober, ok := p.(deployrollout.ServingProbe); ok {
		probe = prober.IsServing
	}
	if policy.Soak > 0 && probe == nil {
		return deployrollout.Outcome{}, fmt.Errorf("%w: soak needs a serving probe", deployrollout.ErrInput)
	}

	out := deployrollout.Outcome{Status: deployrollout.Completed}
	attemptedJoin := make(map[string]bool)
	retirementStarted := false
	abort := func(step deployrollout.Step, instance deployrollout.Instance, cause error) (deployrollout.Outcome, error) {
		out.Status = deployrollout.Aborted
		if !retirementStarted && policy.Rollback == deployrollout.Reverse {
			recoverOn := context.WithoutCancel(ctx)
			for index := len(out.Created) - 1; index >= 0; index-- {
				copy := out.Created[index]
				if attemptedJoin[copy.ID] {
					err := bounded(recoverOn, policy.ReadinessTimeout, func(request context.Context) error {
						return p.Leave(request, copy)
					})
					if err != nil {
						out.RollbackFailures = append(out.RollbackFailures, deployrollout.Failure{Instance: copy, Step: deployrollout.Leave, Err: err})
						continue
					}
				}
				err := bounded(recoverOn, policy.ReadinessTimeout, func(request context.Context) error {
					return p.Destroy(request, copy)
				})
				if err != nil {
					out.RollbackFailures = append(out.RollbackFailures, deployrollout.Failure{Instance: copy, Step: deployrollout.Destroy, Err: err})
				} else {
					out.RolledBack = append(out.RolledBack, copy.ID)
				}
			}
		}
		return out, &deployrollout.AbortError{
			Step: step, FailedID: instance.ID, Cause: cause, Outcome: &out,
			RolledBack: out.RolledBack, RollbackFailures: out.RollbackFailures,
		}
	}
	if hooks.canceled(ctx) {
		return abort(deployrollout.Canceled, deployrollout.Instance{}, cancellation(ctx))
	}

	if lister, ok := p.(deployrollout.Lister); ok && policy.Resume {
		var listed []deployrollout.Instance
		listErr := bounded(ctx, policy.ReadinessTimeout, func(request context.Context) error {
			var err error
			listed, err = lister.List(request)
			if err == nil {
				err = request.Err()
			}
			return err
		})
		if listErr == nil && len(listed) == policy.Replicas {
			if _, invalid := identities(listed); invalid == nil && allServing(ctx, listed, probe, policy.ReadinessTimeout) {
				if hooks.canceled(ctx) {
					return abort(deployrollout.Canceled, deployrollout.Instance{}, cancellation(ctx))
				}
				out.Upstreams = append(out.Upstreams, listed...)
				hooks.progress("Rollout is already complete.")
				return out, nil
			}
		}
	}

	for index := 0; index < policy.Replicas-1; index++ {
		if hooks.canceled(ctx) {
			return abort(deployrollout.Canceled, deployrollout.Instance{}, cancellation(ctx))
		}
		instance, creationErr := p.Create(ctx, index)
		if _, duplicate := seen[instance.ID]; !duplicate && strings.TrimSpace(instance.ID) != "" {
			seen[instance.ID] = struct{}{}
			out.Created = append(out.Created, instance)
		} else if creationErr == nil {
			creationErr = fmt.Errorf("%w: provider created a blank or duplicate instance ID", deployrollout.ErrInput)
		}
		if creationErr != nil {
			return abort(deployrollout.Create, instance, creationErr)
		}
		readyErr := bounded(ctx, policy.ReadinessTimeout, func(request context.Context) error {
			ready, err := p.WaitReady(request, instance, policy.ReadinessTimeout)
			if err == nil && !ready {
				return errNotServing
			}
			return err
		})
		if readyErr != nil {
			return abort(deployrollout.Ready, instance, readyErr)
		}
		if hooks.canceled(ctx) {
			return abort(deployrollout.Canceled, instance, cancellation(ctx))
		}
		attemptedJoin[instance.ID] = true
		if err := p.Join(ctx, instance); err != nil {
			return abort(deployrollout.Join, instance, err)
		}
		out.Upstreams = append(out.Upstreams, instance)
		if healthy, err := hooks.soak(ctx, instance, probe, policy); err != nil || !healthy {
			return abort(deployrollout.Ready, instance, applyHealthError(err))
		}
		hooks.progress("A new instance is ready and serving.")
	}

	if hooks.canceled(ctx) {
		return abort(deployrollout.Canceled, deployrollout.Instance{}, cancellation(ctx))
	}
	if len(out.Upstreams) == 0 || len(current) == 0 {
		return out, nil
	}
	requiredNew := policy.MinHealthy
	if opts.PrimaryServing {
		requiredNew--
	}
	if len(out.Upstreams) < requiredNew || !allServing(ctx, out.Upstreams, probe, policy.ReadinessTimeout) {
		return abort(deployrollout.Capacity, current[0], errNotServing)
	}
	for _, old := range current {
		if hooks.canceled(ctx) {
			return abort(deployrollout.Canceled, old, cancellation(ctx))
		}
		if !allServing(ctx, out.Upstreams, probe, policy.ReadinessTimeout) {
			return abort(deployrollout.Capacity, old, errNotServing)
		}
		// After attempting to change edge membership, preserve the replacement capacity.
		retirementStarted = true
		if err := p.Leave(ctx, old); err != nil {
			out.Failures = append(out.Failures, deployrollout.Failure{Instance: old, Step: deployrollout.Leave, Err: err})
			continue
		}
		if err := p.Drain(ctx, old, policy.Drain); err != nil {
			out.Failures = append(out.Failures, deployrollout.Failure{Instance: old, Step: deployrollout.Drain, Err: err})
			hooks.progress("An old instance did not finish draining cleanly; continuing to destroy it.")
		}
		if err := p.Destroy(ctx, old); err != nil {
			out.Failures = append(out.Failures, deployrollout.Failure{Instance: old, Step: deployrollout.Destroy, Err: err})
			continue
		}
		out.Retired = append(out.Retired, old)
	}
	return out, nil
}

func allServing(ctx context.Context, instances []deployrollout.Instance, probe func(context.Context, deployrollout.Instance) (bool, error), timeout time.Duration) bool {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for _, instance := range instances {
		if ctx.Err() != nil {
			return false
		}
		if probe != nil {
			if healthy, err := probe(ctx, instance); err != nil || !healthy || ctx.Err() != nil {
				return false
			}
		}
	}
	return true
}

func applyHealthError(err error) error {
	if err == nil {
		return errNotServing
	}
	return err
}

func cancellation(ctx context.Context) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return context.Canceled
}
