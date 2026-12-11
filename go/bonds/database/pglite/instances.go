package pglite

import (
	"context"
	"errors"
	"sync"
)

type sharedEngine struct {
	pool *Pool
	stop func() error
}

func (e *sharedEngine) close() error {
	return errors.Join(e.pool.Close(), e.stop())
}

type engineEntry struct {
	ready   chan struct{}
	closing chan struct{}
	engine  *sharedEngine
	err     error
	options string
	refs    int
}

var engines = struct {
	sync.Mutex
	byDirectory map[string]*engineEntry
}{byDirectory: make(map[string]*engineEntry)}

func acquireEngine(ctx context.Context, dir, modules, options string) (*sharedEngine, func() error, error) {
	if dir == MemoryDirectory {
		engine, err := openEngine(ctx, dir, modules, options)
		if err != nil {
			return nil, nil, err
		}
		return engine, engine.close, nil
	}

	for {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		engines.Lock()
		entry := engines.byDirectory[dir]
		if entry == nil {
			entry = &engineEntry{ready: make(chan struct{}), options: options, refs: 1}
			engines.byDirectory[dir] = entry
			engines.Unlock()
			return startSharedEngine(ctx, dir, modules, entry)
		}
		if entry.engine != nil && entry.closing == nil {
			if options != "{}" && options != entry.options {
				engines.Unlock()
				return nil, nil, ErrDirectoryInUse
			}
			entry.refs++
			engines.Unlock()
			return entry.engine, func() error { return releaseEngine(dir, entry) }, nil
		}
		wait := entry.ready
		if entry.closing != nil {
			wait = entry.closing
		}
		engines.Unlock()
		select {
		case <-ctx.Done():
			return nil, nil, ctx.Err()
		case <-wait:
			if entry.err != nil {
				return nil, nil, entry.err
			}
		}
	}
}

func startSharedEngine(ctx context.Context, dir, modules string, entry *engineEntry) (*sharedEngine, func() error, error) {
	engine, err := openEngine(ctx, dir, modules, entry.options)
	engines.Lock()
	entry.engine, entry.err = engine, err
	if err != nil {
		delete(engines.byDirectory, dir)
	}
	close(entry.ready)
	engines.Unlock()
	if err != nil {
		return nil, nil, err
	}
	return engine, func() error { return releaseEngine(dir, entry) }, nil
}

func releaseEngine(dir string, entry *engineEntry) error {
	engines.Lock()
	entry.refs--
	if entry.refs != 0 {
		engines.Unlock()
		return nil
	}
	entry.closing = make(chan struct{})
	engines.Unlock()

	err := entry.engine.close()
	engines.Lock()
	delete(engines.byDirectory, dir)
	close(entry.closing)
	engines.Unlock()
	return err
}
