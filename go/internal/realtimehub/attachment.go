package realtimehub

import (
	"context"
	"net/http"
	"sync"
	"sync/atomic"

	"github.com/molecule-dev/molecule/go/core/realtime"
)

// HTTPAttachment installs a transport on one server and delegates all other requests.
type HTTPAttachment struct {
	mu     sync.Mutex
	server *http.Server
	closed atomic.Bool
}

func (a *HTTPAttachment) Bind(ctx context.Context, server *http.Server, path string, allowTrailingSlash bool, transport http.Handler) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if server == nil || path == "/" {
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
	a.server = server
	return nil
}

// Close disables request routing without writing the running server's Handler.
func (a *HTTPAttachment) Close() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closed.Store(true)
	a.server = nil
}
