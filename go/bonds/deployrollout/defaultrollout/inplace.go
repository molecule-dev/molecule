package defaultrollout

import (
	"context"
	"fmt"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

func (Provider) RunInPlace(ctx context.Context, opts deployrollout.InPlaceOptions) (deployrollout.InPlaceOutcome, error) {
	machines := append([]deployrollout.Instance(nil), opts.Machines...)
	apply, restore := opts.Apply, opts.Rollback
	var probe func(context.Context, deployrollout.Instance) (bool, error)
	if p := opts.Provider; p != nil {
		if len(machines) == 0 {
			var err error
			machines, err = p.List(ctx)
			if err != nil {
				return deployrollout.InPlaceOutcome{}, err
			}
			machines = append([]deployrollout.Instance(nil), machines...)
		}
		if apply == nil {
			apply = p.Replace
		}
		if restore == nil {
			restore = p.Restore
		}
		probe = p.IsServing
	}
	if opts.ProbeServing != nil {
		probe = func(ctx context.Context, machine deployrollout.Instance) (bool, error) {
			return opts.ProbeServing(ctx, machine.ID)
		}
	}
	if _, err := identities(machines); err != nil {
		return deployrollout.InPlaceOutcome{}, err
	}
	opts.Policy.Replicas = len(machines)
	policy, err := ResolvePolicy(opts.Policy, len(machines))
	if err != nil {
		return deployrollout.InPlaceOutcome{}, err
	}
	if len(machines) == 0 || apply == nil || restore == nil && policy.Rollback == deployrollout.Reverse ||
		probe == nil && (policy.Soak > 0 || len(machines) > 1) {
		return deployrollout.InPlaceOutcome{}, fmt.Errorf("%w: in-place rollout requires instances, an apply operation and any policy-required restore and serving probe", deployrollout.ErrInput)
	}
	hooks := prepareHooks(opts.Hooks)
	var touched []deployrollout.Instance
	out := deployrollout.InPlaceOutcome{Instances: machines}
	abort := func(step deployrollout.Step, machine deployrollout.Instance, cause error) (deployrollout.InPlaceOutcome, error) {
		failure := &deployrollout.AbortError{Step: step, FailedID: machine.ID, Cause: cause}
		if policy.Rollback == deployrollout.Reverse {
			recoverOn := context.WithoutCancel(ctx)
			for index := len(touched) - 1; index >= 0; index-- {
				current := touched[index]
				err := bounded(recoverOn, policy.ReadinessTimeout, func(request context.Context) error {
					return restore(request, current)
				})
				if err != nil {
					failure.RollbackFailures = append(failure.RollbackFailures, deployrollout.Failure{Instance: current, Step: deployrollout.Restore, Err: err})
				} else {
					failure.RolledBack = append(failure.RolledBack, current.ID)
				}
			}
		}
		return out, failure
	}

	for index, machine := range machines {
		if hooks.canceled(ctx) {
			return abort(deployrollout.Canceled, machine, cancellation(ctx))
		}
		if len(machines) > 1 {
			serving := 0
			for _, other := range machines {
				if machine.ID != other.ID {
					var healthy bool
					probeErr := bounded(ctx, policy.ReadinessTimeout, func(request context.Context) error {
						var err error
						healthy, err = probe(request, other)
						return err
					})
					if probeErr == nil && healthy {
						serving++
					}
				}
			}
			if hooks.canceled(ctx) {
				return abort(deployrollout.Canceled, machine, cancellation(ctx))
			}
			if serving < min(policy.MinHealthy, len(machines)-1) {
				return abort(deployrollout.Capacity, machine, errNotServing)
			}
		}
		// A failed apply can already have changed the instance.
		touched = append(touched, machine)
		if err := apply(ctx, machine); err != nil {
			return abort(deployrollout.Replace, machine, err)
		}
		if healthy, err := hooks.soak(ctx, machine, probe, policy); err != nil || !healthy {
			return abort(deployrollout.Ready, machine, applyHealthError(err))
		}
		out.Applied = append(out.Applied, machine.ID)
		hooks.progress("An in-place replacement is serving.")
		if opts.Between > 0 && index < len(machines)-1 {
			if err := hooks.Sleep(ctx, opts.Between); err != nil {
				return abort(deployrollout.Canceled, machine, err)
			}
		}
	}
	return out, nil
}
