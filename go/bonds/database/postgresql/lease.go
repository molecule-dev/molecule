package postgresql

import (
	"errors"
	"maps"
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

// LeaseOptions controls each borrowed pool independently.
type LeaseOptions struct {
	AcquireTimeout time.Duration
	Int8AsString   bool
	ObserveFailure database.Observer
	ColumnDecoders map[uint32]database.ColumnDecoder
}

// Lease returns a separately closable handle with its own settings over the
// same wire connections. The engine owner keeps the original pool open until
// all release callbacks have run.
func (p *Pool) Lease(options LeaseOptions, release func() error) (*Pool, error) {
	if options.AcquireTimeout < 0 || release == nil || p.lease != nil {
		return nil, errors.New("postgresql: invalid connection pool lease")
	}
	for oid, decoder := range options.ColumnDecoders {
		if oid == 0 || decoder == nil {
			return nil, errors.New("postgresql: column decoders require a SQL type OID and a function")
		}
	}
	return &Pool{
		pool: p.pool, acquireTimeout: options.AcquireTimeout, lastSimpleQueryResult: p.lastSimpleQueryResult,
		int8AsString: options.Int8AsString, observe: options.ObserveFailure, columnDecoders: maps.Clone(options.ColumnDecoders),
		lease: &poolLease{owner: p, release: release},
	}, nil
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
