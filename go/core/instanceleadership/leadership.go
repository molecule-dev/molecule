// Package instanceleadership coordinates singleton work through renewable lock sessions.
package instanceleadership

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "instance-leadership"

type State string

const (
	Follower State = "follower"
	Leader   State = "leader"
	Stopped  State = "stopped"
)

// Session owns one exclusive backing connection. Closing it releases the lock.
type Session interface {
	TryLock(context.Context) (bool, error)
	Check(context.Context) error
	Close(context.Context) error
}

type Factory func(context.Context) (Session, error)

type Hooks struct {
	// OnAcquired starts singleton work. Its context remains live for the
	// tenure. Work must stop when that context is canceled.
	OnAcquired func(context.Context) error
	// OnLost finishes any cleanup before the instance starts another tenure.
	// Call Release from the application's shutdown path outside these hooks.
	OnLost func(context.Context) error
}

type Provider interface {
	Acquire(context.Context, Hooks) error
	IsLeader() bool
	State() State
	Release(context.Context) error
}

var ErrUnbonded = errors.New("instance leadership provider is not configured")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func IsLeader(registry *bond.Registry) (bool, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return false, err
	}
	return provider.IsLeader(), nil
}

func LeadershipState(registry *bond.Registry) (State, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Stopped, err
	}
	return provider.State(), nil
}

func AcquireLeadership(ctx context.Context, registry *bond.Registry, hooks Hooks) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Acquire(ctx, hooks)
}

func ReleaseLeadership(ctx context.Context, registry *bond.Registry) error {
	provider, err := GetProvider(registry)
	if err != nil {
		return err
	}
	return provider.Release(ctx)
}

type Config struct {
	Open           Factory
	RetryInterval  time.Duration
	Heartbeat      time.Duration
	RequestTimeout time.Duration
}

type Election struct {
	config Config
	mu     sync.Mutex
	state  State
	cancel context.CancelFunc
	done   chan struct{}
	err    error
}

var _ Provider = (*Election)(nil)

func New(config Config) (*Election, error) {
	if config.Open == nil || config.RetryInterval < 0 || config.Heartbeat < 0 || config.RequestTimeout < 0 {
		return nil, errors.New("instance leadership: invalid configuration")
	}
	if config.RetryInterval == 0 {
		config.RetryInterval = 2 * time.Second
	}
	config.RetryInterval = max(50*time.Millisecond, config.RetryInterval)
	if config.Heartbeat == 0 {
		config.Heartbeat = 5 * time.Second
	}
	if config.RequestTimeout == 0 {
		config.RequestTimeout = 5 * time.Second
	}
	return &Election{config: config, state: Follower}, nil
}

// Acquire starts a single background contender and returns immediately.
func (p *Election) Acquire(ctx context.Context, hooks Hooks) error {
	if hooks.OnAcquired == nil {
		return errors.New("instance leadership: an acquisition hook is required")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.done != nil || p.state == Stopped {
		return nil
	}
	worker, cancel := context.WithCancel(ctx)
	p.cancel = cancel
	p.done = make(chan struct{})
	go p.run(worker, hooks)
	return nil
}

func (p *Election) IsLeader() bool { return p.State() == Leader }

func (p *Election) State() State {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.state
}

func (p *Election) Release(ctx context.Context) error {
	p.mu.Lock()
	p.state = Stopped
	done, cancel := p.done, p.cancel
	p.mu.Unlock()
	if cancel == nil {
		return nil
	}
	cancel()
	select {
	case <-done:
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *Election) setState(state State) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.state != Stopped {
		p.state = state
	}
}

func (p *Election) run(ctx context.Context, hooks Hooks) {
	var session Session
	var shutdownErr error
	defer func() {
		shutdownErr = errors.Join(shutdownErr, p.closeSession(ctx, session))
		p.mu.Lock()
		defer p.mu.Unlock()
		p.state = Stopped
		p.err = shutdownErr
		close(p.done)
	}()
	for ctx.Err() == nil {
		if session == nil {
			open, cancel := context.WithTimeout(ctx, p.config.RequestTimeout)
			next, err := p.config.Open(open)
			cancel()
			if err == nil {
				session = next
			} else {
				_ = p.closeSession(ctx, next)
			}
		}
		if session != nil && ctx.Err() == nil {
			attempt, cancel := context.WithTimeout(ctx, p.config.RequestTimeout)
			locked, err := session.TryLock(attempt)
			cancel()
			switch {
			case err != nil:
				_ = p.closeSession(ctx, session)
				session = nil
			case locked && ctx.Err() == nil:
				p.setState(Leader)
				lost := p.serveLeader(ctx, session, hooks)
				if lost != nil {
					// A failed cleanup can leave singleton work active. Stop
					// this contender so it cannot start a second copy.
					shutdownErr = lost
					return
				}
				_ = p.closeSession(ctx, session)
				session = nil
			}
		}
		timer := time.NewTimer(p.config.RetryInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
		case <-timer.C:
		}
	}
}

// serveLeader keeps the session alive while the acquisition hook starts up.
func (p *Election) serveLeader(ctx context.Context, session Session, hooks Hooks) error {
	tenure, cancel := context.WithCancel(ctx)
	started := make(chan error, 1)
	var startResult <-chan error = started
	go func() { started <- invoke(tenure, hooks.OnAcquired) }()
	ticker := time.NewTicker(p.config.Heartbeat)
	defer ticker.Stop()
	remain := true
	for remain {
		select {
		case <-ctx.Done():
			remain = false
		case err := <-startResult:
			startResult = nil
			remain = err == nil
		case <-ticker.C:
			query, done := context.WithTimeout(ctx, p.config.RequestTimeout)
			remain = session.Check(query) == nil
			done()
		}
	}
	p.setState(Follower)
	cancel()
	if startResult != nil {
		<-startResult
	}
	if hooks.OnLost == nil {
		return nil
	}
	cleanup, finish := context.WithTimeout(context.WithoutCancel(ctx), p.config.RequestTimeout)
	defer finish()
	return invoke(cleanup, hooks.OnLost)
}

func invoke(ctx context.Context, hook func(context.Context) error) (err error) {
	defer func() {
		if recover() != nil {
			err = errors.New("instance leadership: hook panicked")
		}
	}()
	return hook(ctx)
}

func (p *Election) closeSession(ctx context.Context, session Session) error {
	if session == nil {
		return nil
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), p.config.RequestTimeout)
	defer cancel()
	return session.Close(cleanup)
}
