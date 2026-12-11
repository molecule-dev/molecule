package fly

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

type InPlaceOptions struct {
	Options
	IsServing         func(context.Context, string) (bool, error)
	Replace           func(context.Context, string) error
	Restore           func(context.Context, string) error
	AllowIrreversible bool
	RestartBudget     time.Duration
	Poll              time.Duration
}

type InPlace struct {
	opts InPlaceOptions
}

var _ deployrollout.InPlaceProvider = (*InPlace)(nil)

func NewInPlace(opts InPlaceOptions) (*InPlace, error) {
	var err error
	opts.Options, err = normalize(opts.Options)
	if err != nil {
		return nil, err
	}
	if opts.IsServing == nil || opts.Restore == nil && !opts.AllowIrreversible || opts.RestartBudget < 0 || opts.Poll < 0 {
		return nil, deployrollout.ErrInput
	}
	return &InPlace{opts: opts}, nil
}

func (p *InPlace) Name() string { return "fly:" + p.opts.App }

func (p *InPlace) List(ctx context.Context) ([]deployrollout.Instance, error) {
	machines, err := p.opts.list(ctx)
	if err != nil {
		return nil, err
	}
	return instances(machines), nil
}

func (p *InPlace) IsServing(ctx context.Context, instance deployrollout.Instance) (bool, error) {
	if !machineID.MatchString(instance.ID) {
		return false, deployrollout.ErrInput
	}
	return p.opts.IsServing(ctx, instance.ID)
}

func (p *InPlace) Replace(ctx context.Context, instance deployrollout.Instance) error {
	if !machineID.MatchString(instance.ID) {
		return deployrollout.ErrInput
	}
	if p.opts.Replace != nil {
		return p.opts.Replace(ctx, instance.ID)
	}
	ready, err := RestartMachine(ctx, p.opts.Options, instance.ID, p.opts.RestartBudget, p.opts.Poll)
	if err == nil && !ready {
		return errors.New("Fly machine did not restart within the allotted time")
	}
	return err
}

func (p *InPlace) Restore(ctx context.Context, instance deployrollout.Instance) error {
	if !machineID.MatchString(instance.ID) {
		return deployrollout.ErrInput
	}
	if p.opts.Restore == nil {
		return deployrollout.ErrUnsupported
	}
	return p.opts.Restore(ctx, instance.ID)
}

func RestartMachine(ctx context.Context, options Options, id string, budget, cadence time.Duration) (bool, error) {
	opts, err := normalize(options)
	if err != nil {
		return false, err
	}
	if budget < 0 || cadence < 0 {
		return false, deployrollout.ErrInput
	}
	request, cancel := context.WithTimeout(ctx, timing(budget, 6*time.Minute))
	defer cancel()
	if err := opts.command(request, "restart", id); err != nil {
		return false, err
	}
	started := false
	ready, err := poll(request, timing(cadence, 5*time.Second), func(run context.Context) (bool, error) {
		state, err := opts.state(run, id)
		if err != nil || state == "started" {
			return state == "started", err
		}
		if !started && (state == "stopped" || state == "suspended") {
			started = true
			return false, opts.command(run, "start", id)
		}
		return false, nil
	})
	if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
		return false, nil
	}
	return ready, err
}

type ReplacementOptions struct {
	Options
	Launch     func(context.Context, int) (Machine, error)
	IsServing  func(context.Context, Machine) (bool, error)
	Join       func(context.Context, Machine) error
	Leave      func(context.Context, Machine) error
	StopBudget time.Duration
	Poll       time.Duration
}

type Replacement struct {
	opts     ReplacementOptions
	mu       sync.RWMutex
	machines map[string]Machine
}

var (
	_ deployrollout.ReplacementProvider = (*Replacement)(nil)
	_ deployrollout.ServingProbe        = (*Replacement)(nil)
	_ deployrollout.Lister              = (*Replacement)(nil)
)

func NewReplacement(opts ReplacementOptions) (*Replacement, error) {
	var err error
	opts.Options, err = normalize(opts.Options)
	if err != nil {
		return nil, err
	}
	if opts.Launch == nil || opts.IsServing == nil || opts.StopBudget < 0 || opts.Poll < 0 {
		return nil, deployrollout.ErrInput
	}
	return &Replacement{opts: opts, machines: make(map[string]Machine)}, nil
}

func (p *Replacement) Name() string { return "fly:" + p.opts.App }

func (p *Replacement) List(ctx context.Context) ([]deployrollout.Instance, error) {
	machines, err := p.opts.list(ctx)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for index, machine := range machines {
		if machineID.MatchString(machine.ID) {
			// The CLI does not know the application's routable address.
			machine.UpstreamURL = p.machines[machine.ID].UpstreamURL
			p.machines[machine.ID] = machine
			machines[index] = machine
		}
	}
	return instances(machines), nil
}

func (p *Replacement) Create(ctx context.Context, index int) (deployrollout.Instance, error) {
	if index < 0 {
		return deployrollout.Instance{}, deployrollout.ErrInput
	}
	machine, err := p.opts.Launch(ctx, index)
	if !machineID.MatchString(machine.ID) {
		if err != nil {
			return deployrollout.Instance{}, err
		}
		return deployrollout.Instance{}, fmt.Errorf("%w: launch returned an invalid Fly machine ID", deployrollout.ErrInput)
	}
	p.mu.Lock()
	p.machines[machine.ID] = machine
	p.mu.Unlock()
	return machine.Instance, err
}

func (p *Replacement) machine(instance deployrollout.Instance) Machine {
	p.mu.RLock()
	deployment := p.machines[instance.ID]
	p.mu.RUnlock()
	deployment.ID = instance.ID
	if instance.UpstreamURL != "" {
		deployment.UpstreamURL = instance.UpstreamURL
	}
	return deployment
}

func (p *Replacement) WaitReady(ctx context.Context, instance deployrollout.Instance, budget time.Duration) (bool, error) {
	if budget < 0 {
		return false, deployrollout.ErrInput
	}
	if budget == 0 {
		return p.IsServing(ctx, instance)
	}
	request, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	ready, err := p.IsServing(request, instance)
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	if request.Err() != nil {
		return false, nil
	}
	return ready, err
}

func (p *Replacement) IsServing(ctx context.Context, instance deployrollout.Instance) (bool, error) {
	if !machineID.MatchString(instance.ID) {
		return false, deployrollout.ErrInput
	}
	return p.opts.IsServing(ctx, p.machine(instance))
}

func (p *Replacement) Join(ctx context.Context, instance deployrollout.Instance) error {
	if p.opts.Join != nil {
		return p.opts.Join(ctx, p.machine(instance))
	}
	return nil
}

func (p *Replacement) Leave(ctx context.Context, instance deployrollout.Instance) error {
	if p.opts.Leave != nil {
		return p.opts.Leave(ctx, p.machine(instance))
	}
	return nil
}

func (p *Replacement) Drain(ctx context.Context, instance deployrollout.Instance, desired time.Duration) error {
	if desired < 0 {
		return deployrollout.ErrInput
	}
	budget := min(desired, timing(p.opts.StopBudget, time.Minute))
	if budget == 0 {
		return nil
	}
	request, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	if err := p.opts.command(request, "stop", instance.ID); err != nil {
		return err
	}
	_, err := poll(request, timing(p.opts.Poll, 2*time.Second), func(run context.Context) (bool, error) {
		state, err := p.opts.state(run, instance.ID)
		return state == "" || state == "stopped" || state == "destroyed", err
	})
	return err
}

func (p *Replacement) Destroy(ctx context.Context, instance deployrollout.Instance) error {
	if err := p.opts.command(ctx, "destroy", instance.ID, "--force"); err != nil {
		return err
	}
	p.mu.Lock()
	delete(p.machines, instance.ID)
	p.mu.Unlock()
	return nil
}
