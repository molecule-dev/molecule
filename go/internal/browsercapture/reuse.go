package browsercapture

import (
	"context"
	"time"

	"github.com/chromedp/chromedp"
)

const idleBrowserTimeout = 5 * time.Second

type browserCache struct {
	lock    chan struct{}
	process *browserProcess
	closed  bool
}

type browserProcess struct {
	context context.Context
	stop    func()
	busy    int
	idle    *time.Timer
}

func discardDiagnostics(string, ...any) {}

func (b *Browser) openPage(ctx context.Context) (context.Context, func(), error) {
	if b.cache == nil {
		proxy, err := startProxy(ctx, b.config.AllowPrivateNetworks)
		if err != nil {
			return nil, nil, safeError(ctx)
		}
		allocator, stopAllocator := b.allocator(ctx, proxy.address)
		page, closePage := chromedp.NewContext(allocator, chromedp.WithLogf(discardDiagnostics), chromedp.WithErrorf(discardDiagnostics))
		return page, func() { closePage(); stopAllocator(); proxy.close() }, nil
	}
	process, err := b.acquire(ctx)
	if err != nil {
		return nil, nil, err
	}
	lifetime, interrupt := context.WithCancel(process.context)
	stopInterrupt := context.AfterFunc(ctx, interrupt)
	page, closePage := chromedp.NewContext(lifetime, chromedp.WithNewBrowserContext())
	return page, func() {
		stopInterrupt()
		closePage()
		interrupt()
		b.cache.release(process)
	}, nil
}

func (b *Browser) acquire(ctx context.Context) (*browserProcess, error) {
	cache := b.cache
	select {
	case cache.lock <- struct{}{}:
		defer func() { <-cache.lock }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if cache.closed || ctx.Err() != nil {
		return nil, safeError(ctx)
	}
	if cached := cache.process; cached != nil {
		select {
		case <-chromedp.FromContext(cached.context).Browser.LostConnection:
			cache.remove()
		default:
		}
	}
	if cache.process == nil {
		process, err := b.startBrowser(ctx)
		if err != nil {
			return nil, err
		}
		cache.process = process
	}
	process := cache.process
	if process.idle != nil {
		process.idle.Stop()
		process.idle = nil
	}
	process.busy++
	return process, nil
}

func (b *Browser) startBrowser(ctx context.Context) (*browserProcess, error) {
	lifetime, interrupt := context.WithCancel(context.Background())
	stopInterrupt := context.AfterFunc(ctx, interrupt)
	proxy, err := startProxy(lifetime, b.config.AllowPrivateNetworks)
	if err != nil {
		stopInterrupt()
		interrupt()
		return nil, safeError(ctx)
	}
	allocator, stopAllocator := b.allocator(lifetime, proxy.address)
	root, closeRoot := chromedp.NewContext(allocator, chromedp.WithLogf(discardDiagnostics), chromedp.WithErrorf(discardDiagnostics))
	stop := func() {
		interrupt()
		closeRoot()
		stopAllocator()
		proxy.close()
	}
	err = chromedp.Do(root)
	stopInterrupt()
	if err != nil || ctx.Err() != nil {
		stop()
		return nil, safeError(ctx)
	}
	return &browserProcess{context: root, stop: stop}, nil
}

func (cache *browserCache) release(process *browserProcess) {
	cache.lock <- struct{}{}
	defer func() { <-cache.lock }()
	if cache.process != process {
		return
	}
	process.busy--
	if process.busy == 0 {
		var timer *time.Timer
		timer = time.AfterFunc(idleBrowserTimeout, func() {
			cache.lock <- struct{}{}
			defer func() { <-cache.lock }()
			if cache.process == process && process.idle == timer {
				cache.remove()
			}
		})
		process.idle = timer
	}
}

// remove requires the cache lock.
func (cache *browserCache) remove() {
	if process := cache.process; process != nil {
		if process.idle != nil {
			process.idle.Stop()
		}
		cache.process = nil
		process.stop()
	}
}

// Close stops any shared Chromium process and releases its private proxy.
func (b *Browser) Close() error {
	if b == nil || b.cache == nil {
		return nil
	}
	cache := b.cache
	cache.lock <- struct{}{}
	defer func() { <-cache.lock }()
	cache.closed = true
	cache.remove()
	return nil
}
