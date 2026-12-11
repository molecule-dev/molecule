package postgresql

import (
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
)

var ErrPoolClosed = errors.New("postgresql: pool is closed")

type poolLease struct {
	owner   *Pool
	release func() error
	closed  atomic.Bool
	once    sync.Once
	err     error
}

func (l *poolLease) close() error {
	l.once.Do(func() {
		l.closed.Store(true)
		l.err = l.release()
	})
	return l.err
}

// Lease returns a separately closable handle with its own settings over the
// same wire connections. The engine owner keeps the original pool open until
// all release callbacks have run.
func (p *Pool) Lease(acquireTimeout time.Duration, observer database.Observer, release func() error) *Pool {
	return &Pool{
		pool: p.pool, acquireTimeout: acquireTimeout, lastSimpleQueryResult: p.lastSimpleQueryResult,
		observe: observer, lease: &poolLease{owner: p, release: release},
	}
}

func (p *Pool) leaseClosed() bool {
	return p.lease != nil && p.lease.closed.Load()
}

// TransactionOwner identifies handles backed by the same wire pool.
func (p *Pool) TransactionOwner() database.Pool {
	if p.lease != nil && !p.leaseClosed() {
		return p.lease.owner
	}
	return p
}
