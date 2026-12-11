package realtimehub

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

// HTTPAttachment installs a transport on one server and delegates all other requests.
type HTTPAttachment struct {
	mu     sync.Mutex
	server *http.Server
	owned  bool
	closed atomic.Bool
}

func (a *HTTPAttachment) Bind(ctx context.Context, server *http.Server, path string, allowTrailingSlash bool, transport http.Handler) error {
	return a.bind(ctx, server, path, allowTrailingSlash, transport, false)
}

func (a *HTTPAttachment) bind(ctx context.Context, server *http.Server, path string, allowTrailingSlash bool, transport http.Handler, owned bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if server == nil || !owned && path == "/" {
		return realtime.ErrInvalid
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed.Load() {
		return realtime.ErrClosed
	}
	if a.server == server {
		return nil
	}
	if a.server != nil {
		return realtime.ErrInvalid
	}
	api := server.Handler
	if api == nil {
		api = http.DefaultServeMux
	}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.closed.Load() && (r.URL.Path == path || allowTrailingSlash && r.URL.Path == path+"/") {
			transport.ServeHTTP(w, r)
			return
		}
		api.ServeHTTP(w, r)
	})
	a.server, a.owned = server, owned
	return nil
}

// Serve starts a transport on an explicitly supplied standalone listener.
// A successful attachment takes ownership of the listener and transport lifetime.
func (a *HTTPAttachment) Serve(ctx context.Context, listener net.Listener, path string, allowTrailingSlash bool, transport interface {
	http.Handler
	Close() error
}) error {
	if listener == nil {
		return realtime.ErrInvalid
	}
	server := &http.Server{Handler: http.NewServeMux(), ReadHeaderTimeout: 5 * time.Second}
	if err := a.bind(ctx, server, path, allowTrailingSlash, transport, true); err != nil {
		return err
	}
	defer transport.Close()
	stop := context.AfterFunc(ctx, func() { _ = server.Close() })
	defer stop()
	err := server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

// Close disables routing and closes a standalone server owned by the attachment.
func (a *HTTPAttachment) Close() {
	a.mu.Lock()
	server, owned := a.server, a.owned
	a.closed.Store(true)
	a.server = nil
	a.mu.Unlock()
	if owned && server != nil {
		_ = server.Close()
	}
}
